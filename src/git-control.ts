import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isEqualOrInside } from "./confine.js";
import { canonical } from "./egress.js";
import {
  askGit,
  isRepositoryScope,
  listGitConfig,
  parseConfigEntry,
  type GitAnswer,
  type GitConfigEntry,
} from "./git-safe.js";

/**
 * Git's own files that decide which code the user's next git command runs: the
 * hooks, the configuration (aliases, filters, `core.hooksPath`), and the pointers
 * that say where those two are. The rest of `.git` stays out of the change
 * trackers, but a run that touches one of these must never look clean.
 */

const MAX_FILES_PER_DIR = 1_000;
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const MAX_MODULES = 2_000;
/** Each lock is an argument of the sandbox command, and its command line is limited. */
const MAX_LOCKED_MODULES = 100;
const READ_CONCURRENCY = 16;

export interface ControlTarget {
  path: string;
  /**
   * `config` is compared by its entries, `dir` stands for the files in it, and a
   * `pointer` is routine as long as it leads to `expected`.
   */
  kind: "file" | "config" | "dir" | "pointer";
  expected?: string;
  /** Reported, but not denied to a confined write run. */
  unlocked?: true;
}

export interface ControlScan {
  targets: ControlTarget[];
  /** Why `targets` may miss a path: git did not answer. */
  unknown?: string;
}

/** Reads a regular file. Never blocks: a FIFO in its place must not hang the bridge. */
async function readRegular(file: string) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await open(file, flags).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const st = await handle.stat();
    if (!st.isFile()) return undefined;
    return { st, content: st.size > MAX_CONTENT_BYTES ? undefined : await handle.readFile() };
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

const readText = async (file: string): Promise<string | undefined> =>
  (await readRegular(file))?.content?.toString("utf8");

const entriesIn = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);

/** The git directories of checked-out submodules, also of nested ones. */
async function moduleGitDirs(dir: string, out: string[] = [], depth = 0): Promise<string[]> {
  if (depth > 12) return out;
  const entries = await entriesIn(dir);
  const isGitDir = depth > 0 && entries.some((e) => e.name === "HEAD");
  if (isGitDir) out.push(dir);
  for (const entry of entries) {
    if (out.length >= MAX_MODULES) break;
    if (!entry.isDirectory() || (isGitDir && entry.name !== "modules")) continue;
    await moduleGitDirs(path.join(dir, entry.name), out, depth + 1);
  }
  return out;
}

/** What one git directory and its common directory hold. */
const ownTargets = (gitDir: string, commonDir: string): ControlTarget[] => [
  { path: path.join(gitDir, "commondir"), kind: "file" },
  { path: path.join(gitDir, "config.worktree"), kind: "config" },
  { path: path.join(commonDir, "config"), kind: "config" },
  { path: path.join(commonDir, "config.worktree"), kind: "config" },
  { path: path.join(commonDir, "hooks"), kind: "dir" },
  // The old way to configure a remote: each file names a URL to talk to.
  { path: path.join(commonDir, "remotes"), kind: "dir" },
  { path: path.join(commonDir, "branches"), kind: "dir" },
];

/** The targets behind one `.git`: a directory, or the file of a linked worktree or submodule. */
async function dotGitTargets(dotGit: string): Promise<ControlTarget[]> {
  const link = await lstat(dotGit).catch(() => undefined);
  if (!link) return [];
  const targets: ControlTarget[] = link.isDirectory() ? [] : [{ path: dotGit, kind: "file" }];
  const st = await stat(dotGit).catch(() => undefined);
  let gitDir = dotGit;
  if (!st?.isDirectory()) {
    const pointer = /^gitdir:\s*(.+)$/m.exec((await readText(dotGit)) ?? "")?.[1];
    if (!pointer) return targets;
    gitDir = path.resolve(path.dirname(dotGit), pointer.trim());
  }
  const common = (await readText(path.join(gitDir, "commondir")))?.trim();
  const commonDir = common ? path.resolve(gitDir, common) : gitDir;
  targets.push(...ownTargets(gitDir, commonDir));

  // Another worktree's files are not locked: `git worktree remove` has to delete them.
  const worktrees = path.join(commonDir, "worktrees");
  for (const { name } of await entriesIn(worktrees)) {
    const pointer = path.join(worktrees, name, "commondir");
    const config = path.join(worktrees, name, "config.worktree");
    targets.push(
      { path: pointer, kind: "pointer", expected: commonDir, unlocked: true },
      { path: config, kind: "config", unlocked: true },
    );
  }
  (await moduleGitDirs(path.join(commonDir, "modules"))).forEach((module, i) => {
    for (const target of ownTargets(module, module)) {
      targets.push(i < MAX_LOCKED_MODULES ? target : { ...target, unlocked: true });
    }
  });
  return targets;
}

async function nearestDotGit(root: string): Promise<string | undefined> {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, ".git");
    if (await lstat(candidate).catch(() => undefined)) return candidate;
    if (dir === path.dirname(dir)) return undefined;
  }
}

const expandHome = (value: string): string =>
  value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value;

/** The files git reads the user's own configuration from, also when they do not exist yet. */
function userConfigFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.GIT_CONFIG_GLOBAL) return [env.GIT_CONFIG_GLOBAL];
  const xdg = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return [path.join(os.homedir(), ".gitconfig"), path.join(xdg, "git", "config")];
}

/** Every configuration file that takes part, and every one that an include names. */
function configTargets(entries: readonly GitConfigEntry[], top: string): ControlTarget[] {
  const targets: ControlTarget[] = userConfigFiles().map((file) => ({
    path: path.resolve(top, file),
    kind: "file",
    unlocked: true,
  }));
  for (const entry of entries) {
    if (!entry.origin.startsWith("file:")) continue;
    const origin = path.resolve(top, entry.origin.slice("file:".length));
    const scope = isRepositoryScope(entry) ? {} : { unlocked: true as const };
    targets.push({ path: origin, kind: "file", ...scope });
    if (entry.value && /^include(?:if\..+)?\.path$/s.test(entry.key)) {
      const included = path.resolve(path.dirname(origin), expandHome(entry.value));
      targets.push({ path: included, kind: "file", ...scope });
    }
  }
  return targets;
}

const HOOK_NAMES = (
  "applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg " +
  "commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-receive update " +
  "proc-receive post-receive post-update reference-transaction push-to-checkout pre-auto-gc " +
  "post-rewrite sendemail-validate fsmonitor-watchman post-index-change"
).split(" ");

/**
 * The hooks directory git really uses. `core.hooksPath` can be `/dev/null`, a common
 * way to turn hooks off, or a directory around the workspace, where only the files
 * with the name of a hook count.
 */
async function hooksTargets(hooks: string, root: string): Promise<ControlTarget[]> {
  const st = await stat(hooks).catch(() => undefined);
  if (st && !st.isDirectory()) return [];
  return isEqualOrInside(path.resolve(root), hooks)
    ? HOOK_NAMES.map((name) => ({ path: path.join(hooks, name), kind: "file" }))
    : [{ path: hooks, kind: "dir" }];
}

/** The first mention of a path wins: a repository's own files come before what git lists. */
function distinct(targets: readonly ControlTarget[]): ControlTarget[] {
  const byPath = new Map<string, ControlTarget>();
  for (const target of targets) {
    if (!byPath.has(target.path)) byPath.set(target.path, target);
  }
  return [...byPath.values()];
}

/** Where `core.hooksPath` leads. Git is asked only for the spellings that need it. */
async function configuredHooks(
  entries: readonly GitConfigEntry[],
  top: string,
): Promise<GitAnswer<string> | undefined> {
  const value = entries.filter((entry) => entry.key === "core.hookspath").at(-1)?.value;
  if (value === undefined) return undefined;
  if (!/^(?:~[^/]|%\()/.test(value)) return path.resolve(top, expandHome(value));
  const answer = await askGit(top, ["rev-parse", "--git-path", "hooks"]);
  return answer === "timeout" || answer === "error"
    ? answer
    : path.resolve(top, answer.replace(/\r?\n$/, ""));
}

/** The control targets of the repository that holds `root`, whose configuration is `listing`. */
export async function repoControl(
  root: string,
  listing?: Promise<GitAnswer<GitConfigEntry[]>>,
): Promise<ControlScan> {
  const dotGit = await nearestDotGit(root);
  if (!dotGit) return { targets: [] };
  const top = path.dirname(dotGit);
  const [own, config] = await Promise.all([dotGitTargets(dotGit), listing ?? listGitConfig(top)]);
  const entries = Array.isArray(config) ? config : [];
  const targets = [...own, ...configTargets(entries, top)];
  const hooks = await configuredHooks(entries, top);
  if (hooks !== undefined && hooks !== "timeout" && hooks !== "error") {
    targets.push(...(await hooksTargets(hooks, root)));
  }
  const late = config === "timeout" || hooks === "timeout";
  return {
    targets: distinct(targets),
    ...(late ? { unknown: "git did not answer in time about its hooks and configuration" } : {}),
  };
}

/** Like {@link repoControl} for a nested `.git`, but asks git only when its answer can differ. */
export async function nestedControl(dotGit: string): Promise<ControlScan> {
  const targets = await dotGitTargets(dotGit);
  for (const target of targets) {
    if (target.kind !== "config") continue;
    if (/hookspath|\[\s*include/i.test((await readText(target.path)) ?? "")) {
      return repoControl(path.dirname(dotGit));
    }
  }
  return { targets };
}

export function mergeControl(scans: readonly ControlScan[]): ControlScan {
  const unknown = scans.find((s) => s.unknown)?.unknown;
  return {
    targets: distinct(scans.flatMap((s) => s.targets)),
    ...(unknown ? { unknown } : {}),
  };
}

/** True when a scan of `targets` reads `file` if it exists. */
export const isControlled = (targets: readonly ControlTarget[], file: string): boolean =>
  targets.some(
    (target) =>
      target.path === file || (target.kind === "dir" && isEqualOrInside(file, target.path)),
  );

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/**
 * Drops what ordinary branch work and editors write to a git configuration and git
 * never runs: `branch.*` entries, unless they hold merge options, a push target or a
 * remote that this file does not configure, and tool notes such as
 * `remote.origin.gh-resolved`.
 */
function lastingEntries(raw: string): string[] {
  const fields = raw.split("\0").filter(Boolean);
  const remotes = new Set(["."]);
  for (const field of fields) {
    const name = /^remote\.(.+)\.url$/s.exec(parseConfigEntry(field).key)?.[1];
    if (name !== undefined) remotes.add(name);
  }
  return fields.filter((field) => {
    const { key, value } = parseConfigEntry(field);
    const [, section, variable] = /^(branch|remote)\..+\.([^.]+)$/s.exec(key) ?? [];
    if (section === "remote") return !variable!.includes("-");
    if (section !== "branch") return true;
    if (variable === "remote") return !remotes.has(value ?? "");
    return variable === "pushremote" || variable === "mergeoptions";
  });
}

const configStates = new Map<string, string>();
const MAX_CONFIG_STATES = 200;

/**
 * What a git configuration says, without the entries that {@link lastingEntries}
 * drops. Git itself parses it, so nothing that only looks like a branch entry gets
 * through. Undefined when git did not answer.
 */
export async function gitConfigState(content: Buffer): Promise<string | undefined> {
  const raw = sha256(content);
  const known = configStates.get(raw);
  if (known) return known;
  const args = ["config", "-f", "-", "--no-includes", "--list", "-z"];
  const listed = await askGit(os.tmpdir(), args, content);
  if (listed === "timeout") return undefined;
  const state = listed === "error" ? `raw:${raw}` : sha256(lastingEntries(listed).join("\0"));
  if (configStates.size >= MAX_CONFIG_STATES) configStates.clear();
  configStates.set(raw, state);
  return state;
}

/** The state of a pointer that leads where git itself makes it lead. */
export const ROUTINE = "routine";

export interface ControlFile {
  path: string;
  mode: number;
  size: number;
  mtimeMs: number;
  ino: number;
  sha256: string;
  /** Equal for two versions that mean the same to git. */
  state: string;
  /** Git did not answer, so an equal meaning can have another `state`. */
  late?: true;
}

async function readControlFile(target: ControlTarget): Promise<ControlFile | undefined> {
  const link = await lstat(target.path).catch(() => undefined);
  if (!link) return undefined;
  // Follow a link: git runs, or reads, what it points to.
  const file = await readRegular(target.path);
  const st = file?.st ?? link;
  let digest = `unreadable:${st.mode}`;
  let state: string | undefined;
  let late = false;
  if (file?.content) {
    digest = sha256(file.content);
    if (target.kind === "config") {
      state = await gitConfigState(file.content);
      late = state === undefined;
    } else if (target.kind === "pointer") {
      const leadsTo = path.resolve(path.dirname(target.path), file.content.toString().trim());
      if (leadsTo === target.expected) state = ROUTINE;
    }
  } else if (file) {
    digest = `meta:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  }
  state ??= digest;
  if (link.isSymbolicLink()) {
    const leadsTo = await readlink(target.path).catch(() => "");
    digest = `symlink:${sha256(`${leadsTo}\0${digest}`)}`;
    state = `${leadsTo}\0${state}`;
  }
  const { mode, size, mtimeMs, ino } = st;
  return {
    path: target.path,
    mode,
    size,
    mtimeMs,
    ino,
    sha256: digest,
    state,
    ...(late ? { late } : {}),
  };
}

/**
 * The files in a hooks directory, nearest first, so that the limit never cuts off a
 * hook itself. Git never runs a `*.sample`.
 */
async function filesIn(dir: string): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  const queue = [dir];
  for (let visited = 0; queue.length > 0; visited++) {
    if (visited >= MAX_FILES_PER_DIR) return { files, truncated: true };
    const current = queue.shift()!;
    const entries = await entriesIn(current);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.endsWith(".sample")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (files.length >= MAX_FILES_PER_DIR) return { files, truncated: true };
      else files.push(full);
    }
  }
  return { files, truncated: false };
}

const isLink = async (file: string): Promise<boolean> =>
  (await lstat(file).catch(() => undefined))?.isSymbolicLink() ?? false;

export interface ControlState {
  files: ControlFile[];
  /** Why a change could be missing from `files`, or a file in it be unchanged. */
  unknown?: string;
}

/** Reads every file behind the targets of a scan. */
export async function readControl(scan: ControlScan): Promise<ControlState> {
  let { unknown } = scan;
  const single: ControlTarget[] = [];
  for (const target of scan.targets) {
    if (target.kind !== "dir") {
      single.push(target);
      continue;
    }
    if (await isLink(target.path)) single.push({ path: target.path, kind: "file" });
    const { files, truncated } = await filesIn(target.path);
    single.push(...files.map((file) => ({ path: file, kind: "file" as const })));
    if (truncated) unknown ??= "too many files in a git hooks directory";
  }
  const files: ControlFile[] = [];
  const wanted = distinct(single);
  for (let i = 0; i < wanted.length; i += READ_CONCURRENCY) {
    const batch = await Promise.all(wanted.slice(i, i + READ_CONCURRENCY).map(readControlFile));
    files.push(...batch.filter((file) => file !== undefined));
  }
  if (files.some((file) => file.late)) {
    unknown ??= "git did not answer in time about a configuration file";
  }
  return { files, ...(unknown ? { unknown } : {}) };
}

/** One digest over the mode and meaning of every file behind a scan. */
export async function controlDigest(
  scan: ControlScan,
): Promise<{ digest: string; unknown?: string }> {
  const { files, unknown } = await readControl(scan);
  const hash = createHash("sha256");
  for (const file of files.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (file.state !== ROUTINE) hash.update(`${file.path}\0${file.mode}\0${file.state}\0`);
  }
  return { digest: hash.digest("hex"), ...(unknown ? { unknown } : {}) };
}

/**
 * The control paths of `roots` a confined write run must not write, with the files
 * that links among them lead to. One that the caller named in `write_paths` is meant
 * to be written, so it is left out.
 */
export async function lockedControlPaths(
  roots: readonly string[],
  writePaths: readonly string[] = [],
): Promise<string[]> {
  const { targets } = mergeControl(await Promise.all(roots.map((root) => repoControl(root))));
  const locked = new Set<string>();
  const links: string[] = [];
  for (const target of targets) {
    if (target.unlocked) continue;
    locked.add(target.path);
    links.push(target.path);
    if (target.kind === "dir") links.push(...(await filesIn(target.path)).files);
  }
  for (const link of links) {
    if (!(await isLink(link))) continue;
    const real = await realpath(link).catch(() => undefined);
    if (real) locked.add(real);
  }
  const named = writePaths.map((target) => canonical(target));
  return [...locked].filter((file) => {
    const real = canonical(file);
    return !named.some((target) => isEqualOrInside(target, real));
  });
}
